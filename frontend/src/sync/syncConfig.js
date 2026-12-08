// Rebuild the release APK after changing this file.
export const TEST_MODE = false;

export const TEST_INTERVAL_MS = 5 * 60 * 1000;
export const DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function createSyncConfig(testMode = TEST_MODE) {
    return {
        apiUrl: 'https://lmfcney0x2.execute-api.us-east-1.amazonaws.com',
        intervalMs: testMode ? TEST_INTERVAL_MS : DAILY_INTERVAL_MS,
        retryDelaysMs: testMode ? [5_000, 10_000, 20_000] : [60_000, 5 * 60_000, 15 * 60_000],
        // Four failed requests end a retry cycle. Retain the SAME batch and
        // permit a fresh cycle after a cooldown, so records never get abandoned.
        recoveryDelayMs: testMode ? 60_000 : 60 * 60_000,
        checkIntervalMs: testMode ? 1_000 : 30_000,
        requestTimeoutMs: 15_000,
        leaseMs: 90_000,
        maxPayloadBytes: 4 * 1024 * 1024,
    };
}

export const SYNC_CONFIG = createSyncConfig(TEST_MODE);
