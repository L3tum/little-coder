// Bun preload for the vendored Plannotator tests.
//
// The upstream package's test files import two monorepo-only helpers that are
// not present in the npm tarball (and therefore not in vendor/plannotator).
// Resolve those imports to the small, hermetic implementations below instead
// of editing the vendored tests or weakening the 14-file test gate.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { plugin } from "bun";

export async function occupyConsecutivePorts(count) {
  const first = 20000 + Math.floor(Math.random() * 20000);

  for (let start = first; start < first + 1000; start++) {
    const servers = [];
    try {
      for (let offset = 0; offset < count; offset++) {
        const server = createServer();
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(start + offset, "127.0.0.1", () => resolve(undefined));
        });
        servers.push(server);
      }
      return { start, servers };
    } catch {
      await Promise.all(servers.map(closeServer));
    }
  }

  throw new Error(`Unable to occupy ${count} consecutive ports`);
}

export async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

export function createTestEnvironment(keys, prefix) {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  const directories = [];

  return {
    reset() {
      for (const key of keys) delete process.env[key];
    },
    restore() {
      for (const key of keys) {
        const value = saved.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    makeTempDir() {
      const directory = mkdtempSync(join(tmpdir(), prefix));
      directories.push(directory);
      return directory;
    },
  };
}

const helpers = fileURLToPath(import.meta.url);
plugin({
  name: "plannotator-vendored-test-helpers",
  setup(build) {
    build.onResolve(
      {
        filter: /^\.\.\/\.\.\/\.\.\/tests\/helpers\/(?:ports|environment)\.ts$/,
      },
      () => ({ path: helpers }),
    );
  },
});
