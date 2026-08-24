import http from "node:http";
import type { Request, Response } from "express";

export function proxyViewer(port: number) {
  return (req: Request, res: Response) => {
    const upstream = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: req.originalUrl,
        method: req.method,
        headers: {
          ...req.headers,
          host: `127.0.0.1:${port}`,
        },
      },
      (incoming) => {
        res.writeHead(incoming.statusCode ?? 502, incoming.headers);
        incoming.pipe(res);
      },
    );

    upstream.on("error", () => {
      if (res.headersSent) return;
      res.status(502).type("html").send(
        `<!doctype html>
<html lang="pt-BR">
  <head><meta charset="utf-8"><title>Streamae</title></head>
  <body style="font-family:sans-serif;background:#0e0f12;color:#f2f0ea;padding:48px">
    <h1>Viewer indisponível</h1>
    <p>O servidor de desenvolvimento do viewer não respondeu em 127.0.0.1:${port}.</p>
    <p>Rode <code>npm run dev</code> e tente de novo.</p>
  </body>
</html>`,
      );
    });

    req.pipe(upstream);
  };
}
