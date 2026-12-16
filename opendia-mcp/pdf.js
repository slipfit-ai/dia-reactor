// Reads PDFs with poppler. Dia's PDF viewer shows extensions an empty page, so
// the file is downloaded again, without the browser's logins.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const DOWNLOAD_TIMEOUT_MS = 60000;
const MAX_TEXT_BYTES = 64 * 1024 * 1024;
// launchd starts the server with a bare PATH that leaves Homebrew out.
const PATH_WITH_HOMEBREW = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].join(':');

/** The user has to do something before this can be read. */
class NeedsUserError extends Error {}

/** Runs a poppler tool; rejects with its stderr attached. */
function poppler(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env: { ...process.env, PATH: PATH_WITH_HOMEBREW }, maxBuffer: MAX_TEXT_BYTES },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        if (error.code === 'ENOENT') return reject(new Error(`${command} is not installed. Run: brew install poppler`));
        if (/password/i.test(stderr)) {
          return reject(new NeedsUserError('This PDF is password-protected. Ask the user for the password or an unlocked local copy.'));
        }
        return reject(new Error(`${command} failed: ${stderr.trim() || error.message}`));
      });
  });
}

/** Downloads a URL; returns its bytes when it's a PDF, else null with the reason. */
async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok) return { bytes: null, reason: `the site answered ${response.status}` };
  const bytes = Buffer.from(await response.arrayBuffer());
  // The signature may follow a few stray bytes, but not many.
  const isPdf = bytes.subarray(0, 1024).includes('%PDF-');
  return isPdf ? { bytes } : { bytes: null, reason: 'the site sent something other than a PDF, often a login page' };
}

/**
 * Text of pages `firstPage` on, at most `maxPages` of them. Anything left out is
 * named in `truncation`. Returns { bytes: null, reason } when it isn't a PDF.
 */
async function readPdf(url, { firstPage = 1, maxPages = 70 } = {}) {
  const { bytes, reason } = await download(url);
  if (!bytes) return { text: null, reason };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dia-reactor-pdf-'));
  try {
    const file = path.join(dir, 'page.pdf');
    fs.writeFileSync(file, bytes);
    const pages = Number((await poppler('pdfinfo', [file])).match(/^Pages:\s+(\d+)/m)?.[1]);
    if (firstPage > pages) throw new Error(`This PDF has ${pages} pages, so it has no page ${firstPage}.`);
    const lastPage = Math.min(pages, firstPage + maxPages - 1);
    const text = (await poppler('pdftotext', ['-f', String(firstPage), '-l', String(lastPage), file, '-'])).trim();

    const truncation = [];
    if (firstPage > 1) truncation.push(`starts at page ${firstPage} of ${pages}`);
    if (lastPage < pages) {
      truncation.push(`stops at page ${lastPage} of ${pages}; for the rest, call again with pdf_first_page ${lastPage + 1}`);
    }
    if (!text) truncation.push('no text found: these pages are probably scanned images');
    return { text, pages, truncation };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { readPdf, NeedsUserError };
