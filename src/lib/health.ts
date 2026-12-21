/**
 * Findings for the page "Health" of admin 8.4.0 and later, the answer to its message `getHealth`.
 * A finding is a condition: an enabled tablet that does not work, with the same reason its card in
 * the device manager shows, or an online tablet with little free storage. An offline tablet is not
 * reported here; admin reports info.connection and info.unreachable itself.
 */

import { problem, translated, type ProblemKey } from './config';
import { ui, type TabletView } from './deviceManager';
import { isObject } from './guards';

/** One finding as admin expects it in the answer to `getHealth`. */
export interface HealthFinding {
    /** Kind of finding; admin shows the findings of one kind together. */
    check: 'tabletNotWorking' | 'storageLow';
    /** admin raises its notification "New errors in the system" for every error. */
    severity: 'error' | 'warning';
    /** Area of the score in admin: a settings error, a failure at runtime, or the device itself */
    lens: 'config' | 'running' | 'devices';
    /** Display name of the tablet */
    subject: string;
    /** Heading of the findings of this kind */
    title: ioBroker.Translated;
    /** What is wrong; for a tablet that does not work, the text of its device manager card */
    message: ioBroker.Translated;
}

/** Storage of a tablet as FreeKiosk reported it last. */
export interface Storage {
    /** Free storage in MB */
    availableMB: number;
    /** Size of the storage in MB, more than 0 */
    totalMB: number;
}

/** What the adapter keeps of a running tablet. */
export interface TabletStatus {
    /** The tablet answered the last poll or is connected over MQTT */
    online: boolean;
    /** Storage from the last status that had a valid one */
    storage?: Storage;
}

/** admin takes at most this many findings of one instance. Known limit: more findings are cut. */
export const MAX_FINDINGS = 20;

/** Less free storage than this, in percent, is a warning. */
export const STORAGE_LOW_PERCENT = 10;

/** Reasons that are no settings error: the start or the broker failed at runtime. */
const RUNNING: ReadonlySet<ProblemKey> = new Set(['problemStartFailed', 'problemBroker']);

/**
 * The storage of a FreeKiosk status (REST `data` or MQTT `state`).
 *
 * @param raw the parsed status
 * @returns undefined when the status has no plausible storage
 */
export function readStorage(raw: unknown): Storage | undefined {
    const storage = isObject(raw) ? raw.storage : undefined;
    if (!isObject(storage)) {
        return undefined;
    }
    const { availableMB, totalMB } = storage;
    if (
        typeof availableMB !== 'number' ||
        typeof totalMB !== 'number' ||
        !Number.isFinite(totalMB) ||
        totalMB <= 0 ||
        !(availableMB >= 0 && availableMB <= totalMB)
    ) {
        return undefined;
    }
    return { availableMB, totalMB };
}

/**
 * @param views every tablet as the device manager lists it
 * @param status what the adapter keeps of every running tablet, by object ID
 * @returns per enabled tablet: an error when it does not work, else a warning when it is online with
 *   less than STORAGE_LOW_PERCENT free storage; empty when all is well
 */
export function healthFindings(views: TabletView[], status: ReadonlyMap<string, TabletStatus>): HealthFinding[] {
    const errors: HealthFinding[] = [];
    const warnings: HealthFinding[] = [];
    for (const { id, name, enabled, problem: found } of views) {
        if (!enabled) {
            continue;
        }
        if (found) {
            errors.push({
                check: 'tabletNotWorking',
                severity: 'error',
                lens: RUNNING.has(found.key) ? 'running' : 'config',
                subject: name,
                title: ui('Tablets that do not work'),
                message: translated(found),
            });
            continue;
        }
        const { online, storage } = status.get(id) ?? { online: false };
        // Offline, the last value may be days old.
        if (!online || !storage) {
            continue;
        }
        const freePercent = (storage.availableMB / storage.totalMB) * 100;
        if (freePercent < STORAGE_LOW_PERCENT) {
            warnings.push({
                check: 'storageLow',
                severity: 'warning',
                lens: 'devices',
                subject: name,
                title: ui('Tablets with little free storage'),
                // Rounded down, so 9.7 % never reads as the threshold itself.
                message: translated(
                    problem(
                        'problemStorageLow',
                        Math.floor(freePercent),
                        Math.round(storage.availableMB),
                        Math.round(storage.totalMB),
                    ),
                ),
            });
        }
    }
    // Errors first, so the cut drops warnings.
    return [...errors, ...warnings].slice(0, MAX_FINDINGS);
}
