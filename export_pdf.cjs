const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const chromePaths = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
];

const chrome = chromePaths.find(p => fs.existsSync(p));
if (!chrome) {
  console.error('Chrome not found');
  process.exit(1);
}

const htmlPath = path.resolve(__dirname, 'index.html');
const fileUrl = 'file:///' + htmlPath.replace(/\\/g, '/');
const outArg = process.argv[2];
const pdfPath = path.resolve(__dirname, outArg || 'To_Be_Document_Terrazzo_v0.3_with_flowcharts.pdf');

function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();

    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej, method });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          try { ws.close(); } catch (_) {}
        }
      });
    });

    ws.addEventListener('message', event => {
      const msg = JSON.parse(event.data.toString());
      if (msg.id && pending.has(msg.id)) {
        const { res, rej, method } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(`CDP ${method} error: ${msg.error.message}`));
        else res(msg.result);
      }
    });

    ws.addEventListener('error', err => reject(err));
  });
}

function launchChromeWithCdp(userDataDir) {
  return new Promise((resolve, reject) => {
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank'
    ];
    const proc = cp.spawn(chrome, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    let stderrBuf = '';

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Timed out waiting for Chrome DevTools endpoint.\n${stderrBuf}`));
      }
    }, 20000);

    proc.stderr.on('data', chunk => {
      stderrBuf += chunk.toString();
      const match = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/\S+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ proc, port: Number(match[2]) });
      }
    });

    proc.on('exit', code => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Chrome exited early with code ${code}.\n${stderrBuf}`));
      }
    });
  });
}

async function waitForPageTarget(port) {
  for (let i = 0; i < 40; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await res.json();
    const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl);
    if (page) return page;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Could not find Chrome page target');
}

async function exportPdf() {
  console.log('Exporting PDF from:', fileUrl);
  console.log('To:', pdfPath);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'terrazzo-pdf-'));
  let proc = null;
  let client = null;

  try {
    const launched = await launchChromeWithCdp(userDataDir);
    proc = launched.proc;

    const target = await waitForPageTarget(launched.port);
    client = await createCdpClient(target.webSocketDebuggerUrl);

    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Page.navigate', { url: fileUrl });

    const waitReadyExpr = `(async () => {
      const start = Date.now();
      while (document.readyState !== 'complete') {
        if (Date.now() - start > 30000) throw new Error('Timed out waiting for document load');
        await new Promise(r => setTimeout(r, 100));
      }
      if (document.fonts && document.fonts.ready) {
        await document.fonts.ready;
      }
      while (true) {
        const blocks = Array.from(document.querySelectorAll('.mermaid'));
        const svgs = blocks.filter(b => b.querySelector('svg'));
        if (blocks.length > 0 && svgs.length === blocks.length) {
          return { mermaidTotal: blocks.length, renderedSvgs: svgs.length };
        }
        if (Date.now() - start > 60000) {
          throw new Error('Timed out waiting for Mermaid SVGs (' + svgs.length + '/' + blocks.length + ')');
        }
        await new Promise(r => setTimeout(r, 150));
      }
    })()`;

    const readyRes = await client.send('Runtime.evaluate', {
      expression: waitReadyExpr,
      awaitPromise: true,
      returnByValue: true
    });
    if (readyRes.exceptionDetails) {
      throw new Error(`Page readiness error: ${JSON.stringify(readyRes.exceptionDetails)}`);
    }

    await new Promise(r => setTimeout(r, 300));
    await client.send('Emulation.setEmulatedMedia', { media: 'print' });

    const scaleRes = await client.send('Runtime.evaluate', {
      expression: `(async () => {
        if (typeof window.preparePrintScaling === 'function') {
          window.preparePrintScaling();
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const pages = Array.from(document.querySelectorAll('section.a4-page'));
        return {
          sectionCount: pages.length,
          svgCount: document.querySelectorAll('.mermaid svg').length
        };
      })()`,
      awaitPromise: true,
      returnByValue: true
    });
    if (scaleRes.exceptionDetails) {
      throw new Error(`Print scaling error: ${JSON.stringify(scaleRes.exceptionDetails)}`);
    }

    const pdfResult = await client.send('Page.printToPDF', {
      printBackground: true,
      preferCSSPageSize: true,
      marginTop: 0,
      marginBottom: 0,
      marginLeft: 0,
      marginRight: 0
    });

    const pdfBuf = Buffer.from(pdfResult.data, 'base64');
    fs.writeFileSync(pdfPath, pdfBuf);

    const pdfText = pdfBuf.toString('latin1');
    const pageMatches = pdfText.match(/\/Type\s*\/Page(?![a-zA-Z])/g) || [];
    const stat = fs.statSync(pdfPath);
    const info = scaleRes.result.value;

    console.log(
      `Success! PDF exported: ${pdfPath} (${(stat.size / 1024 / 1024).toFixed(2)} MB, ${pageMatches.length} PDF pages, ${info.sectionCount} HTML sections, ${info.svgCount} Mermaid SVGs)`
    );
  } finally {
    if (client) client.close();
    if (proc && !proc.killed) {
      try { proc.kill('SIGKILL'); } catch (_) {}
    }
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
  }
}

exportPdf().catch(err => {
  console.error('PDF export failed:', err);
  process.exit(1);
});
