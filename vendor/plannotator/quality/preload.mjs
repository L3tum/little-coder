// Bun preload for the vendored Plannotator tests.
//
// Upstream tests import two monorepo-only helpers that are not present in the
// npm tarball. Resolve those imports to these hermetic implementations instead
// of editing the vendored tests or weakening the test gate.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { plugin } from "bun";

/** @param {number} count */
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

/**
 * @param {import("node:net").Server} server
 * @returns {Promise<void>}
 */
export async function closeServer(server) {
  if (!server.listening) return;
  await new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve(undefined)));
  });
}

/**
 * @param {string[]} keys
 * @param {string} prefix
 */
export function createTestEnvironment(keys, prefix) {
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  /** @type {string[]} */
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
