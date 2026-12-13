import fs from 'node:fs/promises';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const rl = readline.createInterface({ input: stdin, output: stdout });

const OLD_URL = 'http://localhost:3001';
const NEW_URL = (await rl.question('Enter your Render website URL: ')).trim().replace(/\/$/, '');
const PASSCODE = await rl.question('Enter your Author’s Desk passcode: ');

rl.close();

if (!NEW_URL.startsWith('https://')) {
  throw new Error('Please enter your complete HTTPS Render URL.');
}

async function main() {
  console.log('\nConnecting to your old website...');

  const oldResponse = await fetch(`${OLD_URL}/api/content`);

  if (!oldResponse.ok) throw new Error('Could not access old website API.');

  const data = await oldResponse.json();
  const items = data.items;

  if (!Array.isArray(items)) throw new Error('Unexpected old website data format.');

  console.log(`Found ${items.length} memories.`);

  console.log('\nLogging into Render...');

  const login = await fetch(`${NEW_URL}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ passcode: PASSCODE })
  });

  if (!login.ok) throw new Error('Render login failed. Check your passcode.');

  const cookie = login.headers.get('set-cookie')?.split(';')[0];

  if (!cookie) throw new Error('Could not obtain Render admin session.');

  console.log('Login successful. Starting migration...\n');

  let imported = 0;
  let skipped = 0;
  let failed = 0;

  for (let i = 0; i < items.length; i++) {
    const original = items[i];

    try {
      const form = new FormData();

      const item = { ...original };

      let file = null;

      if (original.url && original.type !== 'text') {
        const mediaURL = new URL(original.url, OLD_URL);

        if (mediaURL.origin !== new URL(OLD_URL).origin) {
          throw new Error('Unexpected external media URL.');
        }

        const mediaResponse = await fetch(mediaURL);

        if (!mediaResponse.ok) {
          throw new Error(`Could not retrieve original media: ${original.url}`);
        }

        const buffer = await mediaResponse.arrayBuffer();

        const mime = mediaResponse.headers.get('content-type') ||
          original.mime || 'application/octet-stream';

        const filename = mediaURL.pathname.split('/').pop() || `media-${i}`;

        file = new File([buffer], filename, { type: mime });

        console.log(`Downloading and transferring: ${filename}`);

      } else {
        console.log(`Transferring text: ${original.title || original.id}`);
      }

      // The server generates a new /media/ URL for transferred files.
      delete item.storagePath;

      form.append('item', JSON.stringify(item));

      if (file) form.append('file', file);

      const response = await fetch(`${NEW_URL}/api/admin/import-item`, {
        method: 'POST',
        headers: { Cookie: cookie },
        body: form
      });

      const result = await response.json();

      if (!response.ok) throw new Error(result.error || 'Import failed.');

      if (result.skipped) {
        skipped++;
        console.log('Already present — skipped.');
      } else {
        imported++;
        console.log('Imported successfully.');
      }

    } catch (error) {
      failed++;
      console.error(`FAILED [${i + 1}/${items.length}]:`, error.message);
    }
  }

  console.log('\n================================');
  console.log('       MIGRATION COMPLETE');
  console.log('================================');
  console.log(`Total entries: ${items.length}`);
  console.log(`Imported: ${imported}`);
  console.log(`Skipped: ${skipped}`);
  console.log(`Failed: ${failed}`);
  console.log('================================');

  console.log('\nCheck your Render website and Author’s Desk.');
}

main().catch(error => {
  console.error('\nMigration stopped:', error.message);
  process.exitCode = 1;
});
