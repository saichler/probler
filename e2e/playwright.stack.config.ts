/*
© 2025 Sharon Aicler (saichler@gmail.com)
Layer 8 Ecosystem is licensed under the Apache License, Version 2.0.
*/
import { defineConfig, devices } from '@playwright/test';
import base from './playwright.config';

// The stack specs restart, crash and remove chat pods: they run alone, one at a
// time and without retries. They are not part of `npm test`.
export default defineConfig({
    ...base,
    fullyParallel: false,
    workers: 1,
    retries: 0,
    projects: [{
        name: 'stack',
        testDir: './tests/stack',
        use: { ...devices['Desktop Chrome'], viewport: { width: 1600, height: 1000 } }
    }]
});
