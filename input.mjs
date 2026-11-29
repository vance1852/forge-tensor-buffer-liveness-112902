import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export async function readInput(folder = 'fixtures') {
  const manifest = JSON.parse(await readFile(join(folder, 'manifest.json'), 'utf8'));
  const contents = {};
  for (const name of ['program.txt', 'records.json']) {
    const bytes = await readFile(join(folder, name));
    if (createHash('sha256').update(bytes).digest('hex') !== manifest[name]) {
      throw new Error('资料原始字节与清单不符 ' + name);
    }
    contents[name] = bytes;
  }
  return { source: contents['program.txt'], records: JSON.parse(contents['records.json']) };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const input = await readInput(process.argv[2]);
  console.log(JSON.stringify({ bytes: input.source.length, fields: Object.keys(input.records).sort() }));
}
