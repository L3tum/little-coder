// SPDX-FileCopyrightText: 2026 Hari Srinivasan <harisrini21@gmail.com>
// SPDX-License-Identifier: AGPL-3.0-only
//
// Vendored AGPL code — part of the @observal/pi-insights vendor copy in this
// directory (see ./LICENSE and the repo-root NOTICE). Split out of the
// original single-file module; behavior preserved verbatim.

import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";

import { REPORT_PATH } from "./cache.ts";

export const REPORT_PORT = 5463;

export const REPORT_URL = `http://localhost:${REPORT_PORT}`;

let reportServer: Server | null = null;

export async function startReportServer(): Promise<string> {
  if (reportServer?.listening) return REPORT_URL;

  reportServer = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", REPORT_URL).pathname;
    if (path !== "/" && path !== "/report.html") {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    try {
      const html = await readFile(REPORT_PATH, "utf8");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(html);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end(
        "Pi Insights report has not been generated yet. Run /insights first.",
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE") resolve();
      else reject(err);
    };
    reportServer!.once("error", onError);
    reportServer!.listen(REPORT_PORT, "127.0.0.1", () => {
      reportServer!.off("error", onError);
      resolve();
    });
  });

  return REPORT_URL;
}
