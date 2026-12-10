#!/usr/bin/env node
import fs from "node:fs";
import { aggregateBlindScores } from "./blind.mjs";

const [, , mdPath, keyPath] = process.argv;
if (!mdPath || !keyPath) {
  console.error("Usage: node eval/score-blind.mjs <blind-eval.md> <blind-key.json>");
  process.exit(1);
}

const markdown = fs.readFileSync(mdPath, "utf8");
const blindKey = JSON.parse(fs.readFileSync(keyPath, "utf8"));
const summary = aggregateBlindScores(markdown, blindKey);

console.log("\n=== Kết quả tổng hợp chấm mù ===");
console.table(summary);
