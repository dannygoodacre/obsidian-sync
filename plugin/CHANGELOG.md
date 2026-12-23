# Changelog

## [0.8.0](https://github.com/dannygoodacre/obsidian-syncd/compare/0.7.0...0.8.0) (2026-12-23)


### Features

* **plugin:** ask what to do with files deleted on another device ([#89](https://github.com/dannygoodacre/obsidian-syncd/issues/89)) ([43c250d](https://github.com/dannygoodacre/obsidian-syncd/commit/43c250da00d459168f84cd3ee7604189d427e9ae4963807a44e9d28f86564ba7))

## [0.7.0](https://github.com/dannygoodacre/obsidian-syncd/compare/0.6.0...0.7.0) (2026-12-23)


### Features

* **plugin:** combine a device's notes with the server's on first link or after a restore ([#84](https://github.com/dannygoodacre/obsidian-syncd/issues/84)) ([ceb1bc1](https://github.com/dannygoodacre/obsidian-syncd/commit/ceb1bc1e9e2e715a6efd84e17ac3e57fdfc031bca9d60f43d89cd0e5abc62519))

## [0.6.0](https://github.com/dannygoodacre/obsidian-syncd/compare/0.5.0...0.6.0) (2026-12-23)


### Features

* **plugin:** sync automatically, and list the files the server refuses ([#81](https://github.com/dannygoodacre/obsidian-syncd/issues/81)) ([a4fe379](https://github.com/dannygoodacre/obsidian-syncd/commit/a4fe379d23eeb8059e9282040f85889c4132913225646ffd11eb17a8f14aadc0))

## [0.5.0](https://github.com/dannygoodacre/obsidian-syncd/compare/0.4.0...0.5.0) (2026-12-22)


### Features

* **plugin:** sync renames, including case-only and file-to-folder changes ([#79](https://github.com/dannygoodacre/obsidian-syncd/issues/79)) ([37d7af8](https://github.com/dannygoodacre/obsidian-syncd/commit/37d7af832bb4b520858628f9e80c062eecb069270968c14ad46c361c2e4d06d3))

## [0.4.0](https://github.com/dannygoodacre/obsidian-syncd/compare/0.3.1...0.4.0) (2026-12-22)


### Features

* **plugin:** keep both versions when a file changes on two devices ([#76](https://github.com/dannygoodacre/obsidian-syncd/issues/76)) ([5f96ee9](https://github.com/dannygoodacre/obsidian-syncd/commit/5f96ee9a50f9dcfc304d428eedfdfbee1685a000ad9101f5d39e7da3b8f03f0c))

## [0.3.1](https://github.com/dannygoodacre/obsidian-syncd/compare/0.3.0...0.3.1) (2026-12-22)


### Bug Fixes

* **plugin:** ask again after a mass-delete answer has been used ([#74](https://github.com/dannygoodacre/obsidian-syncd/issues/74)) ([e8e65f5](https://github.com/dannygoodacre/obsidian-syncd/commit/e8e65f57b7749d0e13596a12d2a7bf7c008c163e08d8823af23e6e3a86e81789))

## [0.3.0](https://github.com/dannygoodacre/obsidian-syncd/compare/0.2.0...0.3.0) (2026-12-22)


### Features

* **plugin:** push local creates, edits and deletes ([#72](https://github.com/dannygoodacre/obsidian-syncd/issues/72)) ([e7e809a](https://github.com/dannygoodacre/obsidian-syncd/commit/e7e809a50f9eed41f07135a71362cacfc69e2b990bfade9609e86750d496263e))

## [0.2.0](https://github.com/dannygoodacre/obsidian-syncd/compare/0.1.0...0.2.0) (2026-12-21)


### Features

* **plugin:** add vault interface, sync state and hashing ([#68](https://github.com/dannygoodacre/obsidian-syncd/issues/68)) ([2adaee5](https://github.com/dannygoodacre/obsidian-syncd/commit/2adaee5b9d28caaa269516b809c8bd9f5a5d428326da30b084db852a18386390))
* **plugin:** pull server changes into a clean device ([#70](https://github.com/dannygoodacre/obsidian-syncd/issues/70)) ([c40bff4](https://github.com/dannygoodacre/obsidian-syncd/commit/c40bff451877751fa5033db4ef6e923701367fcff09b270372875bdd97c6e43a))

## 0.1.0 (2026-12-21)

First release of Syncd, the Obsidian plugin for a self-hosted syncd server. Install it with BRAT; it needs Obsidian 1.13.2 or later. It adds settings for your server URL, device name and token (kept in Obsidian's secret storage), and a Test connection button that checks it can reach your server. It doesn't sync files yet: pulling and pushing changes come in later releases.

### Features

* **plugin:** add settings, API client and Test connection ([#61](https://github.com/dannygoodacre/obsidian-sync/issues/61)) ([6014e64](https://github.com/dannygoodacre/obsidian-sync/commit/6014e64091799428f63ccc0af853720a09dfb5e32bd1f8fc659bc8e3876fb25c))
