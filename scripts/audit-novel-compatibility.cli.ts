#!/usr/bin/env node
import process from "node:process";
import { runAuditCli } from "./audit-novel-compatibility.ts";

process.exitCode = await runAuditCli(process.argv.slice(2));
