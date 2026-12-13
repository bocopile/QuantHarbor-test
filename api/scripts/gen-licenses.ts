import { readFileSync, writeFileSync } from 'node:fs';
import { renderLicenses } from './lib/licenses.ts';

const dir = new URL('..', import.meta.url).pathname;
const lock = JSON.parse(readFileSync(`${dir}package-lock.json`, 'utf8')) as Parameters<typeof renderLicenses>[0];
writeFileSync(`${dir}THIRD_PARTY_LICENSES.md`, renderLicenses(lock));
console.log('THIRD_PARTY_LICENSES.md written');
