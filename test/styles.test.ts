import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('cards have no coloured stripe on one side', () => {
    const css = readFileSync('public/styles.css', 'utf8');
    assert.doesNotMatch(css, /border-(left|right|inline-start|inline-end):[^;]*var\(--(accent|warn)/);
});
