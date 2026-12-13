// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

let root: string | null = null;
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); root = null; });

describe("systemd installer", () => {
  it("writes a private token file and an enabled user service", async () => {
    root = await mkdtemp(path.join(tmpdir(), "dagger-service-"));
    const bin = path.join(root, "bin");
    const config = path.join(root, "config");
    await mkdir(bin);
    for (const command of ["systemctl", "loginctl"]) {
      const file = path.join(bin, command);
      await writeFile(file, "#!/bin/sh\nexit 0\n");
      await chmod(file, 0o755);
    }
    const tokenFile = path.join(root, "token");
    const token = "12345678-1234-1234-1234-123456789abc";
    await writeFile(tokenFile, `${token}\n`);
    const script = path.resolve("scripts/install-user-service.sh");
    const result = spawnSync("bash", [script, "--token-file", tokenFile], {
      env: { ...process.env, XDG_CONFIG_HOME: config, PATH: `${bin}:${process.env.PATH}` },
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const secret = path.join(config, "dagger", "proxy.env");
    expect(await readFile(secret, "utf8")).toBe(`DAGGER_TOKEN=${token}\n`);
    expect((await stat(secret)).mode & 0o777).toBe(0o600);
    const unit = await readFile(path.join(config, "systemd", "user", "dagger-proxy.service"), "utf8");
    if (process.platform === "linux") {
      const verify = spawnSync("systemd-analyze", ["verify", "--man=no", path.join(config, "systemd/user/dagger-proxy.service")], { encoding: "utf8" });
      if (!verify.error || (verify.error as NodeJS.ErrnoException).code !== "ENOENT") expect(verify.status, verify.stderr).toBe(0);
    }
    expect(unit).toContain("--daemon");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain(`EnvironmentFile=${secret}`);
  });
});
