#!/usr/bin/env node
/**
 * Writes the demo brains of the overview mindmap into a cognee backend through POST /api/v1/remember,
 * the endpoint the cognee MCP `remember` tool uses.
 *
 *   node scripts/seed_overview_brains.mjs --api http://localhost:8320            write all brains
 *   node scripts/seed_overview_brains.mjs --api https://... --only 产品手册      write one brain
 *   node scripts/seed_overview_brains.mjs --api https://... --dry-run            show what would be written
 *
 * Sign in with COGNEE_API_KEY or COGNEE_API_TOKEN when the backend requires it.
 * Brains that already exist are skipped, so existing data is never touched.
 * The content is made up. Every brain is a dataset of its own and can be deleted as a whole.
 */
import { readFile } from "node:fs/promises";

const args = process.argv.slice(2);
const option = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const api = option("--api")?.replace(/\/+$/, "");
const only = option("--only");
const dryRun = args.includes("--dry-run");
if (!api) {
  console.error("Missing --api, e.g. --api http://localhost:8320");
  process.exit(2);
}

const headers = {};
if (process.env.COGNEE_API_KEY) headers["X-Api-Key"] = process.env.COGNEE_API_KEY;
if (process.env.COGNEE_API_TOKEN) headers.Authorization = `Bearer ${process.env.COGNEE_API_TOKEN}`;

async function call(path, init = {}) {
  const response = await fetch(`${api}/api/v1${path}`, { ...init, headers, signal: AbortSignal.timeout(15 * 60_000) });
  const body = await response.text();
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

function toDocument(brain) {
  const entries = brain.entries.map((entry) => `## ${entry.name}\n\n${entry.name}：${entry.text}`);
  const links = brain.links.map(([from, to, relation]) => `- ${from} ${relation} ${to}`);
  return `# ${brain.name}\n\n${entries.join("\n\n")}\n\n## 关联\n\n${links.join("\n")}\n`;
}

// The document already states its entities and relations, so extraction only has to copy them.
// Without this the model translates about half of the relation names into English.
const EXTRACTION_PROMPT = `你从一份结构化的中文文档中抽取知识图谱，只抽取文档写明的内容。
节点：每个二级标题（"关联"除外）是一个节点，名称与标题完全一致，类型统一为"概念"，描述用该标题下的原文，保留完整句子和标点。不要为日期、数字或其他词语单独建节点。
关系：只使用"关联"一节列出的关系，每行格式为"起点 关系 终点"。关系名逐字照抄中文，不翻译，不改写，不加下划线。每条关系的描述写成一句完整的中文。`;

const seedFile = new URL("../cognee-frontend/src/app/(app)/overview-mindmap/seedBrains.json", import.meta.url);
const { brains } = JSON.parse(await readFile(seedFile, "utf8"));
const existing = new Set((await call("/datasets")).map((dataset) => dataset.name));
let failures = 0;

for (const brain of brains) {
  if (only && brain.name !== only) continue;
  if (existing.has(brain.name)) {
    console.log(`skip   ${brain.name} (already exists)`);
    continue;
  }
  const text = toDocument(brain);
  if (dryRun) {
    console.log(`would write ${brain.name}: ${brain.entries.length} entries, ${text.length} characters`);
    continue;
  }
  const form = new FormData();
  form.append("data", new Blob([text], { type: "text/plain" }), `${brain.name}.txt`);
  form.append("datasetName", brain.name);
  form.append("custom_prompt", EXTRACTION_PROMPT);
  const started = Date.now();
  try {
    const result = await call("/remember", { method: "POST", body: form });
    console.log(`wrote  ${brain.name} in ${((Date.now() - started) / 1000).toFixed(0)} s, status ${result.status ?? "unknown"}`);
  } catch (error) {
    failures += 1;
    console.error(`failed ${brain.name}: ${error.message}`);
  }
}
process.exit(failures > 0 ? 1 : 0);
