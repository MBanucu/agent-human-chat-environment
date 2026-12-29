#!/usr/bin/env node
// Unit checks for pasted-image uploads: type sniffing, size limits, storage and
// the markdown image link the composer inserts. No server or browser is used.
import { DatabaseSync } from 'node:sqlite';
import {
	checkImageBytes,
	detectImageType,
	MAX_IMAGE_BYTES,
	saveImageUpload,
	getImageUpload
} from '../src/lib/server/uploads.ts';
import { renderMarkdown } from '../src/lib/markdown.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF = new TextEncoder().encode('GIF89a-fake-image');
const WEBP = new Uint8Array([...new TextEncoder().encode('RIFF'), 0, 0, 0, 0, ...new TextEncoder().encode('WEBP'), 1, 2]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');

check('sniffs PNG bytes', detectImageType(PNG) === 'image/png');
check('sniffs JPEG bytes', detectImageType(JPEG) === 'image/jpeg');
check('sniffs GIF bytes', detectImageType(GIF) === 'image/gif');
check('sniffs WebP bytes', detectImageType(WEBP) === 'image/webp');
check('rejects SVG text', detectImageType(SVG) === null);
check('rejects plain text', detectImageType(new TextEncoder().encode('hello')) === null);
check('rejects empty bytes', checkImageBytes(new Uint8Array()).ok === false);
const tooLarge = checkImageBytes(new Uint8Array(MAX_IMAGE_BYTES + 1));
check('rejects bytes over the size cap', !tooLarge.ok && tooLarge.error === 'too_large');
check('accepts a small PNG with its mime', checkImageBytes(PNG).ok === true);

const db = new DatabaseSync(':memory:');
db.exec(`
	CREATE TABLE uploads (
		id TEXT PRIMARY KEY,
		participant_id TEXT,
		mime TEXT NOT NULL,
		size INTEGER NOT NULL,
		data BLOB NOT NULL,
		created_at TEXT NOT NULL
	);
`);
const saved = saveImageUpload(db, 'p_human', PNG, 'image/png');
check(
	'saves an upload with an unguessable url',
	/^\/api\/uploads\/[A-Za-z0-9_-]{22}$/.test(saved.url) &&
		saved.id.length === 22 &&
		saved.mime === 'image/png' &&
		saved.size === PNG.length
);
const loaded = getImageUpload(db, saved.id);
check(
	'reads the stored bytes back unchanged',
	loaded !== null &&
		loaded.mime === 'image/png' &&
		loaded.size === PNG.length &&
		loaded.data.length === PNG.length &&
		loaded.data.every((byte, index) => byte === PNG[index])
);
check('unknown upload id returns null', getImageUpload(db, 'does-not-exist') === null);
const second = saveImageUpload(db, 'p_human', GIF, 'image/gif');
check('two uploads get different ids', second.id !== saved.id);

const rendered = renderMarkdown(`Look:\n\n![image](${saved.url})`);
check(
	'markdown renders the image link as an img tag',
	rendered.includes(`<img src="${saved.url}" alt="image">`)
);
const external = renderMarkdown('![other](https://example.com/pic.png)');
check('external markdown images still render', external.includes('<img src="https://example.com/pic.png"'));
const unsafe = renderMarkdown('![x](javascript:alert(1))');
check('unsafe image targets are rejected', !unsafe.includes('src="javascript:'));
db.close();

if (failed) {
	console.error('Image paste check failed.');
	process.exit(1);
}
console.log('All image paste checks passed.');
