#!/usr/bin/env node
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { runCli } from "../lib/esm/plugins/cli/index.js";

const embeddedTemplateRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "plugin", "v2");
runCli(process.argv.slice(2), { out: console.log, err: console.error, cwd: process.cwd(), embeddedTemplateRoot }).then((code) => process.exit(code));
