#!/usr/bin/env bun
// ThankGodForOpenCode: vendors the Compute Management student MCP server (`cmjobs.py`, `cmjobs_mcp.py`) that release
// archives ship under `mcp/cmjobs/`, next to the binary.
//   bun run packages/cli/script/sync-cmjobs.ts --from <ThankGodForComputeManagement checkout>
//   bun run packages/cli/script/sync-cmjobs.ts --check
import path from "node:path"
import { parseArgs } from "node:util"

const dir = path.join(import.meta.dir, "..", "mcp", "cmjobs")
const files = ["cmjobs.py", "cmjobs_mcp.py"]
const source = "ThankGodForComputeManagement/clients/python"
const args = parseArgs({ options: { from: { type: "string" }, check: { type: "boolean" } } }).values

if (args.check) {
  const vendor = await Bun.file(path.join(dir, "VENDOR.json")).json()
  const bad = await Promise.all(
    files.map(async (name) => ((await sha256(path.join(dir, name))) === vendor.files?.[name] ? [] : [name])),
  ).then((results) => results.flat())
  if (bad.length) {
    console.error(`cmjobs vendor check failed: ${bad.join(", ")} do not match VENDOR.json`)
    process.exit(1)
  }
  console.log(`cmjobs vendor check passed (${source}@${vendor.commit})`)
  process.exit(0)
}

if (!args.from) {
  console.error("usage: sync-cmjobs.ts --from <ThankGodForComputeManagement checkout> | --check")
  process.exit(2)
}
const root = path.resolve(args.from)
const python = Bun.file(path.join(root, "clients", "python", "cmjobs_mcp.py")).size
  ? path.join(root, "clients", "python")
  : root
await Promise.all(files.map((name) => Bun.write(path.join(dir, name), Bun.file(path.join(python, name)))))
const commit = Bun.spawnSync(["git", "-C", python, "rev-parse", "HEAD"]).stdout.toString().trim() || "unknown"
const hashes = Object.fromEntries(
  await Promise.all(files.map(async (name) => [name, await sha256(path.join(dir, name))] as const)),
)
await Bun.write(path.join(dir, "VENDOR.json"), JSON.stringify({ source, commit, files: hashes }, null, 2) + "\n")
console.log(`vendored ${files.join(", ")} from ${source}@${commit}`)

// Hashes the LF form: git stores these files with LF, and a Windows checkout may hold CRLF.
async function sha256(file: string) {
  const text = (await Bun.file(file).text()).replaceAll("\r\n", "\n")
  return new Bun.CryptoHasher("sha256").update(text).digest("hex")
}
