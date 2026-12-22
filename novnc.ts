import type { Express } from 'express';
import path from 'node:path';

export function registerNoVncImplementation(
  app: Express,
  publicDir: string,
  viewerMode: string,
): void {
  app.get('/vnc', (_req, res) => {
    res.sendFile(path.join(publicDir, 'vnc.html'));
  });

  app.get('/viewer-config', (req, res) => {
    const configured = String(process.env.BROWSER_VNC_URL || '').trim();
    const vncUrl = configured || `${req.protocol}://${req.hostname}:6080/browser.html`;
    res.json({ vncUrl, viewerMode });
  });

  app.get('/', (_req, res) => {
    res.sendFile(path.join(
      publicDir,
      viewerMode === 'vnc' ? 'vnc.html' : 'stream.html',
    ));
  });
}
