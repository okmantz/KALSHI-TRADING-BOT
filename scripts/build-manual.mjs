// npm run manual → writes docs/USER-MANUAL.md from js/manual.js
import fs from 'node:fs';
import { manualMarkdown } from '../js/manual.js';
fs.mkdirSync('docs', { recursive: true });
fs.writeFileSync('docs/USER-MANUAL.md', manualMarkdown());
console.log('wrote docs/USER-MANUAL.md');
