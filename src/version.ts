// Path: src/version.ts
// The bot's version, from package.json (one place for it): in its log when it
// joins and in its status. A new version is a new entry in CHANGELOG.md and a
// git tag (v0.1.0).

import pkg from "../package.json";

export const VERSION: string = (pkg as { version?: string }).version ?? "0.0.0";
