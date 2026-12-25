#!/usr/bin/env node
import { renderMarkdown } from '../src/lib/markdown.ts';

let failed = false;
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
	if (!ok) failed = true;
}

const formatted = renderMarkdown(
	'# Heading\n\n**bold** and *em* and `code`\n\n- one\n- two\n\n[link](https://example.com)\n\n| A | B |\n| - | - |\n| 1 | 2 |'
);
check('renders headings', formatted.includes('<h1>Heading</h1>'));
check('renders emphasis and inline code', formatted.includes('<strong>bold</strong>') && formatted.includes('<em>em</em>') && formatted.includes('<code>code</code>'));
check('renders lists', formatted.includes('<ul>') && formatted.includes('<li>one</li>'));
check('renders links', formatted.includes('<a href="https://example.com">link</a>'));
check('renders tables', formatted.includes('<table>') && formatted.includes('<td>1</td>'));
check('turns single newlines into breaks', renderMarkdown('first\nsecond').includes('<br>'));

const unsafe = renderMarkdown(
	'<script>alert(1)</script>\n\n[x](javascript:alert(1))\n\n[y](data:text/html,<script>alert(1)</script>)'
);
check('escapes raw HTML', unsafe.includes('&lt;script&gt;') && !unsafe.includes('<script>'));
check('rejects unsafe link targets', !unsafe.includes('href="javascript:') && !unsafe.includes('href="data:'));

if (failed) {
	console.error('Markdown check failed.');
	process.exit(1);
}
console.log('All markdown checks passed.');
